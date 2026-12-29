/*
 * Declares schema ownership and table invariants for each database role.
 * The reconciler consumes these definitions without touching application data.
 */
import { discoveryFields } from '@closechat/shared/profile';

export type DatabaseRole = 'business' | 'keys' | 'audit';
export interface TableDefinition {
  name: string;
  columns: Record<string, string>;
  constraints: readonly string[];
}

export const chatMessageExtensionColumns = {
  content_format: 'TINYINT UNSIGNED NOT NULL DEFAULT 0',
  recalled_at: 'DATETIME(3) NULL',
  system_kind: 'VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL',
  audience_account_id: 'BINARY(16) NULL',
  reply_seq: 'BIGINT UNSIGNED NULL',
  // 系统消息的落位锚点：它的显示位置跟着被锚定的那条消息，而投递顺序仍按自身 seq。
  anchor_seq: 'BIGINT UNSIGNED NULL',
  // 转发批次：同一批逐条转发共用一个键，重试时据此返回原消息序号而不重复写入。
  forward_batch_id: 'VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL',
};

const counter = 'BIGINT UNSIGNED NOT NULL DEFAULT 0';
const counts = { text_count: counter, media_count: counter, attachments: counter,
  read_count: counter, added: counter, removed: counter };
const zoneDay = { zone: 'VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL', day_ms: 'BIGINT UNSIGNED NOT NULL' };

export const communityTables: TableDefinition[] = [
  { name: 'profile_options', columns: {
    account_id: 'BINARY(16) NOT NULL',
    fuzzy: 'BOOLEAN NOT NULL DEFAULT ' + String(discoveryFields.fuzzy.default).toUpperCase(),
    nickname_search: 'BOOLEAN NOT NULL DEFAULT ' + String(discoveryFields.nicknameSearch.default).toUpperCase(),
    heatmap: 'BOOLEAN NOT NULL DEFAULT TRUE',
    details: 'MEDIUMBLOB NULL', detail_scopes: 'MEDIUMBLOB NULL', revision: counter,
  }, constraints: ['PRIMARY KEY (account_id)'] },
  { name: 'friend_applications', columns: {
    sender_id: 'BINARY(16) NOT NULL', recipient_id: 'BINARY(16) NOT NULL',
    requested_at: 'DATETIME(3) NOT NULL', verification: 'BLOB NULL',
  }, constraints: ['PRIMARY KEY (sender_id, recipient_id)'] },
  { name: 'notice_receipts', columns: {
    account_id: 'BINARY(16) NOT NULL', notice_id: 'VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
    revision: 'INT UNSIGNED NOT NULL', confirmed_at: 'DATETIME(3) NOT NULL',
  }, constraints: ['PRIMARY KEY (account_id, notice_id, revision)'] },
  { name: 'activity_delta', columns: {
    ...zoneDay, event_id: 'BINARY(16) NOT NULL', account_id: 'BINARY(16) NOT NULL', ...counts,
  }, constraints: ['PRIMARY KEY (zone, day_ms, event_id)'] },
  { name: 'activity_daily', columns: {
    ...zoneDay, account_id: 'BINARY(16) NOT NULL', ...counts, minutes: counter, last_minute: counter,
    legacy_flags: 'TINYINT UNSIGNED NOT NULL DEFAULT 0',
  }, constraints: ['PRIMARY KEY (zone, account_id, day_ms)', 'KEY activity_days (zone, day_ms)'] },
  { name: 'activity_context', columns: {
    ...zoneDay, account_id: 'BINARY(16) NOT NULL', conversation_id: 'BINARY(16) NOT NULL',
    read_count: counter, added: counter, removed: counter,
  }, constraints: ['PRIMARY KEY (zone, account_id, day_ms, conversation_id)'] },
  { name: 'activity_history', columns: {
    ...zoneDay, source_id: 'BINARY(16) NOT NULL', active: counter, senders: counter, readers: counter,
    text_count: counter, media_count: counter, inbound: counter, outbound: counter,
    samples: counter, last_sample: counter, incomplete: 'BOOLEAN NOT NULL DEFAULT FALSE',
    through_account: 'BINARY(16) NULL', completed: 'BOOLEAN NOT NULL DEFAULT FALSE',
  }, constraints: ['PRIMARY KEY (zone, day_ms, source_id)'] },
  { name: 'activity_latest', columns: {
    ...zoneDay, account_id: 'BINARY(16) NOT NULL',
  }, constraints: ['PRIMARY KEY (zone, account_id)', 'KEY activity_latest_day (zone, day_ms)'] },
  { name: 'activity_totals', columns: {
    ...zoneDay, ...counts, minutes: counter, active: counter, senders: counter, readers: counter,
    latest: counter, inbound: counter, outbound: counter, last_sample: counter, samples: counter,
    sketch_seen: counter,
    sketch: 'MEDIUMBLOB NULL', estimate: counter,
  }, constraints: ['PRIMARY KEY (zone, day_ms)'] },
  { name: 'activity_writers', columns: {
    ...zoneDay, writer: 'BINARY(16) NOT NULL', hour_ms: 'BIGINT UNSIGNED NOT NULL', inbound: counter, outbound: counter,
  }, constraints: ['PRIMARY KEY (zone, day_ms, writer, hour_ms)'] },
  { name: 'activity_flushes', columns: {
    ...zoneDay, batch_id: 'BINARY(16) NOT NULL', at_ms: counter, events: counter, duration_ms: counter,
  }, constraints: ['PRIMARY KEY (zone, day_ms, batch_id)', 'KEY activity_flush_time (zone, at_ms)'] },
];

export const databaseSchema: Record<DatabaseRole, readonly TableDefinition[]> = {
  business: [
    ...communityTables,
    { name: 'users', columns: {
      account_id: "BINARY(16) NOT NULL",
      username: "VARCHAR(39) CHARACTER SET ascii COLLATE ascii_bin NOT NULL",
      nickname: "VARCHAR(48) NOT NULL",
      bio: "VARCHAR(280) NOT NULL DEFAULT ''",
      avatar_base64: "MEDIUMTEXT NULL",
      joined_at: "DATETIME(3) NOT NULL",
      status: "ENUM('active', 'suspended', 'closed') NOT NULL DEFAULT 'active'",
      profile_visibility: "ENUM('public', 'friends', 'self') NOT NULL DEFAULT 'friends'",
      nickname_visibility: "ENUM('public', 'friends', 'self') NOT NULL DEFAULT 'friends'",
      bio_visibility: "ENUM('public', 'friends', 'self') NOT NULL DEFAULT 'self'",
      joined_at_visibility: "ENUM('public', 'friends', 'self') NOT NULL DEFAULT 'self'",
      searchable: "BOOLEAN NOT NULL DEFAULT TRUE",
      shares_presence: "BOOLEAN NOT NULL DEFAULT FALSE",
      desktop_sticker_direct: "BOOLEAN NOT NULL DEFAULT FALSE",
      forward_privacy: "BOOLEAN NOT NULL DEFAULT FALSE",
      created_at: "DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)",
      updated_at: "DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)",
    }, constraints: [
      "PRIMARY KEY (account_id)",
      "UNIQUE KEY accounts_username_unique (username)",
      "KEY accounts_status_joined (status, joined_at)",
    ] },
    { name: 'invitations', columns: {
      invitation_id: "BINARY(16) NOT NULL",
      code_digest: "BINARY(32) NOT NULL",
      max_uses: "INT UNSIGNED NOT NULL",
      used_count: "INT UNSIGNED NOT NULL DEFAULT 0",
      expires_at: "DATETIME(3) NULL",
      revoked_at: "DATETIME(3) NULL",
      created_by: "BINARY(16) NOT NULL",
      created_at: "DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)",
    }, constraints: [
      "PRIMARY KEY (invitation_id)",
      "UNIQUE KEY invitations_code_digest_unique (code_digest)",
      "KEY invitations_expiry (expires_at, revoked_at)",
      "CONSTRAINT invitations_remaining_check CHECK (max_uses > 0 AND used_count <= max_uses)",
    ] },
    { name: 'account_credentials', columns: {
      account_id: "BINARY(16) NOT NULL",
      password_hash: "VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL",
    }, constraints: [
      "PRIMARY KEY (account_id)",
      "CONSTRAINT account_credentials_user_fk FOREIGN KEY (account_id) REFERENCES users (account_id)",
    ] },
    { name: 'devices', columns: {
      device_id: "BINARY(16) NOT NULL",
      account_id: "BINARY(16) NOT NULL",
      label: "VARCHAR(128) NOT NULL",
      created_at: "DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)",
      revoked_at: "DATETIME(3) NULL",
    }, constraints: [
      "PRIMARY KEY (device_id)",
      "UNIQUE KEY devices_owner (account_id, device_id)",
      "CONSTRAINT devices_owner_fk FOREIGN KEY (account_id) REFERENCES users (account_id)",
    ] },
    { name: 'chat_refresh_sessions', columns: {
      session_id: "BINARY(16) NOT NULL",
      account_id: "BINARY(16) NOT NULL",
      device_id: "BINARY(16) NOT NULL",
      refresh_digest: "BINARY(32) NOT NULL",
      created_at: "DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)",
      expires_at: "DATETIME(3) NOT NULL",
      rotated_at: "DATETIME(3) NULL",
      login_ip: "VARCHAR(45) NULL",
      last_seen_at: "DATETIME(3) NULL",
      revoked_at: "DATETIME(3) NULL",
    }, constraints: [
      "PRIMARY KEY (session_id)",
      "UNIQUE KEY refresh_digest_unique (refresh_digest)",
      "CONSTRAINT refresh_device_owner_fk FOREIGN KEY (account_id, device_id) REFERENCES devices (account_id, device_id)",
    ] },
    { name: 'chat_refresh_consumed', columns: {
      session_id: 'BINARY(16) NOT NULL', refresh_digest: 'BINARY(32) NOT NULL',
      consumed_at: 'DATETIME(3) NOT NULL',
    }, constraints: ['PRIMARY KEY (session_id, refresh_digest)', 'CONSTRAINT refresh_consumed_session_fk FOREIGN KEY (session_id) REFERENCES chat_refresh_sessions (session_id) ON DELETE CASCADE'] },
    { name: 'conversations', columns: {
      conversation_id: "BINARY(16) NOT NULL",
      chat_type: "ENUM('cloud', 'secret') NOT NULL DEFAULT 'cloud'",
      seq: "BIGINT UNSIGNED NOT NULL DEFAULT 0",
      created_at: "DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)",
    }, constraints: [
      "PRIMARY KEY (conversation_id)",
    ] },
    { name: 'conversation_members', columns: {
      conversation_id: "BINARY(16) NOT NULL",
      account_id: "BINARY(16) NOT NULL",
      joined_at: "DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)",
    }, constraints: [
      "PRIMARY KEY (conversation_id, account_id)",
      "KEY conversation_members_account (account_id)",
      "CONSTRAINT conversation_members_conversation_fk FOREIGN KEY (conversation_id) REFERENCES conversations (conversation_id)",
      "CONSTRAINT conversation_members_account_fk FOREIGN KEY (account_id) REFERENCES users (account_id)",
    ] },
    { name: 'friends', columns: {
      account_id: "BINARY(16) NOT NULL",
      friend_id: "BINARY(16) NOT NULL",
      status: "ENUM('pending', 'accepted', 'removed') NOT NULL",
      requested_by: "BINARY(16) NOT NULL",
      updated_at: "DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)",
    }, constraints: [
      "PRIMARY KEY (account_id, friend_id)",
      "KEY friends_status (account_id, status)",
      "CONSTRAINT friends_account_fk FOREIGN KEY (account_id) REFERENCES users (account_id)",
      "CONSTRAINT friends_friend_fk FOREIGN KEY (friend_id) REFERENCES users (account_id)",
    ] },
    { name: 'messages', columns: {
      conversation_id: "BINARY(16) NOT NULL",
      seq: "BIGINT UNSIGNED NOT NULL",
      message_id: "BINARY(16) NOT NULL",
      sender_account_id: "BINARY(16) NOT NULL",
      sender_device_id: "BINARY(16) NOT NULL",
      client_msg_id: "VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL",
      chat_type: "ENUM('cloud', 'secret') NOT NULL DEFAULT 'cloud'",
      body_ciphertext: "MEDIUMBLOB NOT NULL",
      key_version: "SMALLINT UNSIGNED NOT NULL",
      search_indexed: "BOOLEAN NOT NULL DEFAULT FALSE",
      ...chatMessageExtensionColumns,
      created_at: "DATETIME(3) NOT NULL",
    }, constraints: [
      "PRIMARY KEY (conversation_id, seq)",
      "UNIQUE KEY messages_id (message_id)",
      "UNIQUE KEY messages_client_idempotency (sender_device_id, client_msg_id)",
      "KEY messages_search_backlog (conversation_id, search_indexed, seq)",
      "KEY messages_created (conversation_id, created_at)",
      "CONSTRAINT messages_conversation_fk FOREIGN KEY (conversation_id) REFERENCES conversations (conversation_id)",
      "CONSTRAINT messages_sender_fk FOREIGN KEY (sender_account_id) REFERENCES users (account_id)",
    ] },
    { name: 'search_terms', columns: {
      conversation_id: 'BINARY(16) NOT NULL',
      term_digest: 'BINARY(16) NOT NULL',
      seq: 'BIGINT UNSIGNED NOT NULL',
    }, constraints: [
      'PRIMARY KEY (conversation_id, term_digest, seq)',
      'KEY search_terms_message (conversation_id, seq)',
      'CONSTRAINT search_terms_message_fk FOREIGN KEY (conversation_id, seq) REFERENCES messages (conversation_id, seq)',
    ] },
    { name: 'search_accounts', columns: {
      account_id: 'BINARY(16) NOT NULL',
      state_ciphertext: 'BLOB NOT NULL',
    }, constraints: [
      'PRIMARY KEY (account_id)',
      'CONSTRAINT search_accounts_owner_fk FOREIGN KEY (account_id) REFERENCES users (account_id)',
    ] },
    { name: 'cloud_policy', columns: {
      owner_id: 'BINARY(16) NOT NULL',
      auto_release: 'BOOLEAN NOT NULL DEFAULT FALSE',
    }, constraints: [
      'PRIMARY KEY (owner_id)',
      'CONSTRAINT cloud_policy_owner_fk FOREIGN KEY (owner_id) REFERENCES users (account_id)',
    ] },
    { name: 'media_objects', columns: {
      media_id: 'BINARY(16) NOT NULL',
      conversation_id: 'BINARY(16) NOT NULL',
      owner_id: 'BINARY(16) NOT NULL',
      message_seq: 'BIGINT UNSIGNED NULL',
      backend_id: 'VARCHAR(67) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
      key_prefix: 'VARCHAR(120) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
      descriptor: 'JSON NOT NULL',
      expires_at: 'DATETIME(3) NOT NULL',
    }, constraints: [
      'PRIMARY KEY (media_id)',
      'KEY media_unpublished (message_seq, expires_at)',
      'KEY media_usage (owner_id, message_seq)',
      'KEY media_location (backend_id, key_prefix)',
      'CONSTRAINT media_owner_fk FOREIGN KEY (owner_id) REFERENCES users (account_id)',
      'CONSTRAINT media_conversation_fk FOREIGN KEY (conversation_id) REFERENCES conversations (conversation_id)',
      'CONSTRAINT media_message_fk FOREIGN KEY (conversation_id, message_seq) REFERENCES messages (conversation_id, seq)',
    ] },
    { name: 'stickers', columns: {
      sticker_id: 'BINARY(16) NOT NULL',
      owner_id: 'BINARY(16) NOT NULL',
      backend_id: 'VARCHAR(67) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
      key_prefix: 'VARCHAR(120) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
      descriptor: 'JSON NOT NULL',
      ready: 'BOOLEAN NOT NULL DEFAULT FALSE',
      expires_at: 'DATETIME(3) NULL',
      created_at: 'DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)',
    }, constraints: [
      'PRIMARY KEY (sticker_id)',
      'KEY stickers_owner (owner_id, ready, created_at)',
      'KEY stickers_expiry (ready, expires_at)',
      'CONSTRAINT stickers_owner_fk FOREIGN KEY (owner_id) REFERENCES users (account_id)',
    ] },
    { name: 'sticker_pack_libraries', columns: {
      owner_id: 'BINARY(16) NOT NULL',
      library: 'JSON NOT NULL',
    }, constraints: [
      'PRIMARY KEY (owner_id)',
      'CONSTRAINT sticker_pack_owner_fk FOREIGN KEY (owner_id) REFERENCES users (account_id) ON DELETE CASCADE',
    ] },
    { name: 'forward_groups', columns: {
      group_id: 'BINARY(16) NOT NULL',
      conversation_id: 'BINARY(16) NOT NULL',
      seq: 'BIGINT UNSIGNED NOT NULL',
      owner_id: 'BINARY(16) NOT NULL',
      body_ciphertext: 'MEDIUMBLOB NOT NULL',
      key_version: 'SMALLINT UNSIGNED NOT NULL',
      created_at: 'DATETIME(3) NOT NULL',
    }, constraints: [
      'PRIMARY KEY (group_id)',
      'UNIQUE KEY forward_groups_message (conversation_id, seq)',
      'CONSTRAINT forward_groups_message_fk FOREIGN KEY (conversation_id, seq) REFERENCES messages (conversation_id, seq)',
      'CONSTRAINT forward_groups_owner_fk FOREIGN KEY (owner_id) REFERENCES users (account_id)',
    ] },
    { name: 'message_visibility', columns: {
      account_id: 'BINARY(16) NOT NULL',
      conversation_id: 'BINARY(16) NOT NULL',
      seq: 'BIGINT UNSIGNED NOT NULL',
      deleted_at: 'DATETIME(3) NULL',
      deleted_by: 'BINARY(16) NULL',
      updated_at: 'DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)',
    }, constraints: [
      'PRIMARY KEY (account_id, conversation_id, seq)',
      'KEY message_visibility_account_deleted (account_id, deleted_at)',
      'CONSTRAINT message_visibility_message_fk FOREIGN KEY (conversation_id, seq) REFERENCES messages (conversation_id, seq)',
      'CONSTRAINT message_visibility_account_fk FOREIGN KEY (account_id) REFERENCES users (account_id)',
      'CONSTRAINT message_visibility_deleted_by_fk FOREIGN KEY (deleted_by) REFERENCES users (account_id)',
    ] },
    { name: 'message_deliveries', columns: {
      device_id: "BINARY(16) NOT NULL",
      conversation_id: "BINARY(16) NOT NULL",
      seq: "BIGINT UNSIGNED NOT NULL",
      queued_at: "DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)",
      delivered_at: "DATETIME(3) NULL",
    }, constraints: [
      "PRIMARY KEY (device_id, conversation_id, seq)",
      "KEY message_deliveries_pending (device_id, delivered_at)",
      "CONSTRAINT message_deliveries_conversation_fk FOREIGN KEY (conversation_id, seq) REFERENCES messages (conversation_id, seq)",
    ] },
    { name: 'message_reactions', columns: {
      conversation_id: 'BINARY(16) NOT NULL',
      seq: 'BIGINT UNSIGNED NOT NULL',
      account_id: 'BINARY(16) NOT NULL',
      choice: 'BLOB NULL',
      revision: 'BIGINT UNSIGNED NOT NULL DEFAULT 0',
      seen_revision: 'BIGINT UNSIGNED NOT NULL DEFAULT 0',
    }, constraints: [
      'PRIMARY KEY (conversation_id, seq, account_id)',
      'CONSTRAINT reaction_member_fk FOREIGN KEY (conversation_id, account_id) REFERENCES conversation_members (conversation_id, account_id)',
      'CONSTRAINT reaction_message_fk FOREIGN KEY (conversation_id, seq) REFERENCES messages (conversation_id, seq)',
    ] },
    { name: 'message_seen', columns: {
      account_id: 'BINARY(16) NOT NULL',
      conversation_id: 'BINARY(16) NOT NULL',
      seq: 'BIGINT UNSIGNED NOT NULL',
    }, constraints: [
      'PRIMARY KEY (account_id, conversation_id, seq)',
      'CONSTRAINT message_seen_member_fk FOREIGN KEY (conversation_id, account_id) REFERENCES conversation_members (conversation_id, account_id)',
      'CONSTRAINT message_seen_message_fk FOREIGN KEY (conversation_id, seq) REFERENCES messages (conversation_id, seq)',
    ] },
    { name: 'conversation_reads', columns: {
      account_id: "BINARY(16) NOT NULL",
      conversation_id: "BINARY(16) NOT NULL",
      last_seq: "BIGINT UNSIGNED NOT NULL DEFAULT 0",
      updated_at: "DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)",
    }, constraints: [
      "PRIMARY KEY (account_id, conversation_id)",
      "CONSTRAINT conversation_reads_member_fk FOREIGN KEY (conversation_id, account_id) REFERENCES conversation_members (conversation_id, account_id)",
    ] },
    { name: 'plugin_registry', columns: {
      slot: 'TINYINT UNSIGNED NOT NULL', revision: 'INT UNSIGNED NOT NULL', catalog: 'JSON NOT NULL',
    }, constraints: ['PRIMARY KEY (slot)'] },
    { name: 'plugin_guards', columns: {
      account_id: 'BINARY(16) NOT NULL', conversation_id: 'BINARY(16) NOT NULL', seq: 'BIGINT UNSIGNED NOT NULL',
      plugin_id: 'VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
    }, constraints: ['PRIMARY KEY (account_id, conversation_id, seq, plugin_id)',
      'CONSTRAINT plugin_guards_message_fk FOREIGN KEY (conversation_id, seq) REFERENCES messages (conversation_id, seq)',
      'CONSTRAINT plugin_guards_user_fk FOREIGN KEY (account_id) REFERENCES users (account_id)'] },
    { name: 'plugin_logs', columns: {
      id: 'BINARY(16) NOT NULL', occurred_at: 'BIGINT NOT NULL',
      level: "ENUM('info', 'warning', 'error') NOT NULL", source: 'VARCHAR(80) NOT NULL', message: 'VARCHAR(300) NOT NULL',
    }, constraints: ['PRIMARY KEY (id)', 'KEY plugin_logs_time (occurred_at)'] },
    { name: 'plugin_storage', columns: {
      plugin_id: 'VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL', account_id: 'BINARY(16) NOT NULL',
      state: 'MEDIUMBLOB NOT NULL', bytes: 'INT UNSIGNED NOT NULL', revision: 'INT UNSIGNED NOT NULL', updated_at: 'BIGINT NOT NULL',
    }, constraints: ['PRIMARY KEY (plugin_id, account_id)', 'CONSTRAINT plugin_storage_user_fk FOREIGN KEY (account_id) REFERENCES users (account_id)'] },
    { name: 'plugin_migrations', columns: {
      plugin_id: 'VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL', digest: 'CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
      applied_at: 'BIGINT NOT NULL', tables_count: 'INT UNSIGNED NOT NULL', columns_count: 'INT UNSIGNED NOT NULL',
    }, constraints: ['PRIMARY KEY (plugin_id)'] },
    { name: 'admin_grants', columns: {
      grant_id: "BINARY(16) NOT NULL", account_id: "BINARY(16) NOT NULL",
      role: "ENUM('viewer', 'moderator', 'admin', 'superadmin') NOT NULL",
      granted_by: "BINARY(16) NOT NULL", granted_at: "DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)", expires_at: 'DATETIME(3) NULL',
    }, constraints: ['PRIMARY KEY (grant_id)', 'UNIQUE KEY admin_grants_account_role (account_id, role)', 'KEY admin_grants_active (account_id, expires_at)', 'CONSTRAINT admin_grants_account_fk FOREIGN KEY (account_id) REFERENCES users (account_id)', 'CONSTRAINT admin_grants_actor_fk FOREIGN KEY (granted_by) REFERENCES users (account_id)'] },
    { name: 'admin_sessions', columns: {
      session_id: 'BINARY(16) NOT NULL', account_id: 'BINARY(16) NOT NULL', token_digest: 'BINARY(32) NOT NULL',
      created_at: 'DATETIME(3) NOT NULL', last_seen_at: 'DATETIME(3) NOT NULL', expires_at: 'DATETIME(3) NOT NULL', revoked_at: 'DATETIME(3) NULL',
    }, constraints: ['PRIMARY KEY (session_id)', 'UNIQUE KEY admin_sessions_token_unique (token_digest)', 'KEY admin_sessions_account (account_id, revoked_at)', 'CONSTRAINT admin_sessions_account_fk FOREIGN KEY (account_id) REFERENCES users (account_id)'] },
    { name: 'admin_root_state', columns: {
      root_slot: 'TINYINT UNSIGNED NOT NULL', account_id: 'BINARY(16) NULL', bootstrap_digest: 'BINARY(32) NULL',
      bootstrap_expires_at: 'DATETIME(3) NULL', bootstrap_consumed_at: 'DATETIME(3) NULL', initialized_at: 'DATETIME(3) NULL',
      mfa_required: 'BOOLEAN NOT NULL DEFAULT TRUE', root_version: 'BIGINT UNSIGNED NOT NULL DEFAULT 0',
    }, constraints: ['PRIMARY KEY (root_slot)', 'CONSTRAINT admin_root_slot_singleton CHECK (root_slot = 1)', 'CONSTRAINT admin_root_account_fk FOREIGN KEY (account_id) REFERENCES users (account_id)'] },
    { name: 'admin_mfa_credentials', columns: {
      account_id: 'BINARY(16) NOT NULL', credential_ciphertext: 'VARBINARY(2048) NOT NULL', key_version: 'SMALLINT UNSIGNED NOT NULL', enrolled_at: 'DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)',
    }, constraints: ['PRIMARY KEY (account_id)', 'CONSTRAINT admin_mfa_account_fk FOREIGN KEY (account_id) REFERENCES users (account_id)'] },
    { name: 'admin_action_tokens', columns: {
      token_digest: 'BINARY(32) NOT NULL', account_id: 'BINARY(16) NOT NULL', action: 'VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
      target_id: 'BINARY(16) NULL', expires_at: 'DATETIME(3) NOT NULL', consumed_at: 'DATETIME(3) NULL',
    }, constraints: ['PRIMARY KEY (token_digest)', 'KEY admin_action_token_expiry (expires_at, consumed_at)', 'CONSTRAINT admin_action_token_account_fk FOREIGN KEY (account_id) REFERENCES users (account_id)'] },
    { name: 'audit_outbox', columns: {
      event_id: 'BINARY(16) NOT NULL', request_id: 'BINARY(16) NOT NULL', actor_id: 'BINARY(16) NULL', action: 'VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
      target_type: 'VARCHAR(48) CHARACTER SET ascii COLLATE ascii_bin NOT NULL', target_id: 'BINARY(16) NULL',
      outcome: "ENUM('success', 'denied', 'failure') NOT NULL", metadata: 'JSON NOT NULL', occurred_at: 'DATETIME(3) NOT NULL',
      delivered_at: 'DATETIME(3) NULL', attempt_count: 'INT UNSIGNED NOT NULL DEFAULT 0',
    }, constraints: ['PRIMARY KEY (event_id)', 'UNIQUE KEY audit_outbox_request_action (request_id, action)', 'KEY audit_outbox_pending (delivered_at, occurred_at)'] },
  ],
  audit: [
    { name: 'admin_audit_events', columns: {
      event_id: "BINARY(16) NOT NULL",
      request_id: "BINARY(16) NOT NULL",
      actor_id: "BINARY(16) NULL",
      action: "VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL",
      target_type: "VARCHAR(48) CHARACTER SET ascii COLLATE ascii_bin NOT NULL",
      target_id: "BINARY(16) NULL",
      outcome: "ENUM('success', 'denied', 'failure') NOT NULL",
      metadata: "JSON NOT NULL",
      occurred_at: "DATETIME(3) NOT NULL",
      stored_at: "DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)",
    }, constraints: [
      "PRIMARY KEY (event_id)",
      "UNIQUE KEY audit_request_action_unique (request_id, action)",
      "KEY audit_actor_time (actor_id, occurred_at)",
      "KEY audit_action_time (action, occurred_at)",
    ] },
  ],
  keys: [
    { name: 'device_auth_keys', columns: {
      device_id: "BINARY(16) NOT NULL",
      key_version: "SMALLINT UNSIGNED NOT NULL",
      auth_key_id: "BINARY(8) NOT NULL",
      sealed_key: "VARBINARY(512) NOT NULL",
      created_at: "DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)",
      retired_at: "DATETIME(3) NULL",
    }, constraints: [
      "PRIMARY KEY (device_id, key_version)",
      "UNIQUE KEY device_auth_key_id (auth_key_id)",
    ] },
    { name: 'account_message_keys', columns: {
      account_id: "BINARY(16) NOT NULL",
      key_version: "SMALLINT UNSIGNED NOT NULL",
      wrapped_key: "VARBINARY(512) NOT NULL",
      created_at: "DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)",
      retired_at: "DATETIME(3) NULL",
    }, constraints: [
      "PRIMARY KEY (account_id, key_version)",
    ] },
  ],
};
// These extensions depend on core chat tables. Keep their DDL after the parent
// keys in the installer and share those exact definitions with the admin plan.
export const reactionTables = databaseSchema.business.filter(table => table.name === 'message_reactions');
