use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Row, postgres::PgRow};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::OnceLock,
};

use crate::{
    ApiError,
    models::{GoogleChatClaims, ProxyRecord},
    tokens::CODEMODE_SANDBOX_ID,
};

/// The principal attributes a built configuration depends on.
///
/// `{principal}` is the SQL expression for the principal id, so the same
/// definition serves a proxy (`p.principal_id`) and a principal without one
/// (`pr.id`).
fn principal_fields(principal: &str, fallback_clause: &str) -> String {
    format!(
        "pr.sync_config_cache_version AS principal_cache_version, \
         to_jsonb(pr) AS principal, u.email AS console_user_email, u.id AS console_user_id, \
         COALESCE(u.admin, false) AS console_user_admin, u.status AS console_user_status, \
         EXISTS ( \
             SELECT 1 FROM slack_bot_channels sb \
             WHERE sb.team_id = pr.slack_team_id \
         ) AS slack_bot_home_team, \
         EXISTS ( \
             SELECT 1 FROM slack_bot_channels sb \
             WHERE sb.team_id = pr.slack_team_id \
               AND sb.channel_id = pr.slack_channel_id \
               AND sb.active = true \
               AND sb.archived = false \
         ) AS slack_channel_active, \
         EXISTS ( \
             SELECT 1 FROM grants rg JOIN static_secrets rs ON rs.id = rg.static_secret_id \
             JOIN broker_credentials rb ON rb.id = rs.broker_credential_id \
             JOIN oauth_apps ra ON ra.id = rb.oauth_app_id \
             WHERE rg.principal_id = {principal} AND ra.owner_only \
         ) AS has_owner_only_grant, \
         COALESCE(( \
             SELECT jsonb_agg(effective.channel_id ORDER BY effective.channel_id) \
             FROM ( \
                 SELECT permissions.channel_id \
                 FROM slack_channel_permissions permissions \
                 WHERE permissions.principal_id = {principal} \
                    OR permissions.role_id IN (SELECT role_id FROM principal_roles WHERE principal_id = {principal}) \
                    {fallback_clause} \
                 GROUP BY permissions.channel_id \
                 HAVING bool_or(permissions.history_enabled) \
             ) effective \
         ), '[]'::jsonb) AS slack_history_channel_ids"
    )
}

fn actor_email_expr(actor_id: &str) -> String {
    format!(
        "( \
             SELECT NULLIF(lower(trim(au.email)), '') \
             FROM principals ap \
            JOIN users au ON au.status = 'active' AND ( \
                ( \
                    ( \
                        ap.kind = 'console_user' \
                        OR ( \
                            ap.kind = 'slack_dm' \
                            AND NULLIF(trim(ap.slack_user_id), '') IS NOT NULL \
                            AND NULLIF(trim(ap.slack_team_id), '') IS NOT NULL \
                            AND NULLIF(lower(trim(ap.slack_email)), '') = NULLIF(lower(trim(au.email)), '') \
                            AND EXISTS ( \
                                SELECT 1 FROM slack_bot_channels sb \
                                WHERE sb.team_id = ap.slack_team_id \
                                  AND sb.active \
                            ) \
                            AND NOT EXISTS ( \
                                SELECT 1 FROM user_identities conflict \
                                WHERE conflict.user_id = au.id \
                                  AND conflict.provider = 'slack' \
                                  AND conflict.subject !~ '^\\s*$' \
                                  AND conflict.team_id !~ '^\\s*$' \
                                  AND (lower(trim(conflict.subject)), lower(trim(conflict.team_id))) \
                                      IS DISTINCT FROM (lower(trim(ap.slack_user_id)), lower(trim(ap.slack_team_id))) \
                            ) \
                            AND NOT EXISTS ( \
                                SELECT 1 FROM user_identities owner \
                                WHERE owner.user_id <> au.id \
                                  AND owner.provider = 'slack' \
                                  AND lower(trim(owner.subject)) = lower(trim(ap.slack_user_id)) \
                                  AND lower(trim(owner.team_id)) = lower(trim(ap.slack_team_id)) \
                            ) \
                        ) \
                    ) \
                    AND au.id = ap.console_user_id \
                    AND EXISTS ( \
                         SELECT 1 FROM user_identities cui \
                         WHERE cui.user_id = au.id \
                           AND cui.email_verified \
                           AND NULLIF(lower(trim(cui.email)), '') = NULLIF(lower(trim(au.email)), '') \
                     ) \
                 ) \
                 OR ( \
                     ap.kind IS DISTINCT FROM 'console_user' \
                     AND EXISTS ( \
                         SELECT 1 FROM user_identities ui \
                         WHERE ui.user_id = au.id AND ui.provider = 'slack' \
                           AND ui.email_verified \
                           AND NULLIF(lower(trim(ui.email)), '') = NULLIF(lower(trim(au.email)), '') \
                           AND ui.subject ~ '^([UW][A-Z0-9]{{8,}}|USLACK)$' \
                           AND ui.team_id ~ '^[TE][A-Z0-9]{{8,}}$' \
                           AND NULLIF(trim(ap.slack_user_id), '') IS NOT NULL \
                           AND NULLIF(trim(ap.slack_team_id), '') IS NOT NULL \
                           AND lower(trim(ui.subject)) = lower(trim(ap.slack_user_id)) \
                           AND lower(trim(ui.team_id)) = lower(trim(ap.slack_team_id)) \
                           AND NOT EXISTS ( \
                               SELECT 1 FROM user_identities other \
                               WHERE other.user_id = ui.user_id AND other.provider = 'slack' \
                                 AND other.subject !~ '^\\s*$' AND other.team_id !~ '^\\s*$' \
                                 AND (other.subject, other.team_id) IS DISTINCT FROM (ui.subject, ui.team_id) \
                           ) \
                     ) \
                 ) \
             ) \
             WHERE ap.id = {actor_id} \
             ORDER BY au.id \
             LIMIT 1 \
         ) AS actor_email"
    )
}

pub(crate) async fn load_proxy(
    pool: &PgPool,
    token: &str,
) -> Result<Option<ProxyRecord>, ApiError> {
    let token_hash = hex::encode(Sha256::digest(token.as_bytes()));
    let sql = format!(
        "SELECT p.id, p.name, p.labels, p.principal_id, p.requester_principal_id, \
                p.principal_assigned_at AT TIME ZONE 'UTC' AS principal_assigned_at, \
                p.requester_principal_assigned_at AT TIME ZONE 'UTC' AS requester_principal_assigned_at, \
                {fields}, {actor_email} \
         FROM proxies p \
         LEFT JOIN principals pr ON pr.id = p.principal_id \
         LEFT JOIN users u ON u.id = pr.console_user_id \
         WHERE p.bearer_token_hash = $1",
        fields = principal_fields("p.principal_id", ""),
        actor_email = actor_email_expr("COALESCE(p.requester_principal_id, p.principal_id)"),
    );
    let row = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(token_hash)
        .fetch_optional(pool)
        .await
        .map_err(centaur_console_db::Error::Database)?;
    let Some(row) = row else {
        return Ok(None);
    };
    let mut record = ProxyRecord {
        id: row.get("id"),
        name: row.get("name"),
        labels: row.get("labels"),
        principal_id: row.get("principal_id"),
        fallback_principal_id: None,
        requester_principal_id: row.get("requester_principal_id"),
        suppress_console_delegate: false,
        autonomous_channel_turn: false,
        principal_assigned_at: row.get("principal_assigned_at"),
        requester_principal_assigned_at: row.get("requester_principal_assigned_at"),
        principal_cache_version: None,
        principal: None,
        console_user_email: None,
        actor_email: None,
        console_user_id: None,
        console_user_admin: false,
        console_user_status: None,
        slack_bot_home_team: false,
        slack_channel_active: false,
        slack_history_channel_ids: json!([]),
        google_chat: GoogleChatClaims::default(),
        google_chat_delegate: false,
        has_owner_only_grant: false,
    };
    apply_principal_fields(&row, &mut record);
    populate_google_chat(pool, &mut record).await?;
    Ok(Some(record))
}

/// The configuration inputs for a principal with no proxy row, as the Code
/// Mode tenant route needs them. The synthetic record keeps the sandbox name
/// and an empty label set; the principal itself is re-read live.
pub(crate) async fn load_principal_record(
    pool: &PgPool,
    principal_id: i64,
    fallback_principal_id: Option<i64>,
    requester_principal_id: Option<i64>,
    suppress_console_delegate: bool,
    autonomous_channel_turn: bool,
) -> Result<Option<ProxyRecord>, ApiError> {
    let fallback_principal_id = fallback_principal_id.filter(|&id| id != principal_id);
    let fallback_clause = "OR ($2::bigint IS NOT NULL AND (permissions.principal_id = $2         OR permissions.role_id IN (SELECT role_id FROM principal_roles WHERE principal_id = $2)))";
    let sql = format!(
        "SELECT {fields}, {actor_email}, fb.id AS resolved_fallback_principal_id \
         FROM principals pr \
         LEFT JOIN users u ON u.id = pr.console_user_id \
         LEFT JOIN principals fb ON fb.id = $2 \
         WHERE pr.id = $1",
        fields = principal_fields("pr.id", fallback_clause),
        actor_email = actor_email_expr("COALESCE($3::bigint, pr.id)"),
    );
    let row = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(principal_id)
        .bind(fallback_principal_id)
        .bind(requester_principal_id)
        .fetch_optional(pool)
        .await
        .map_err(centaur_console_db::Error::Database)?;
    let Some(row) = row else {
        return Ok(None);
    };
    let resolved_fallback_principal_id: Option<i64> = row.get("resolved_fallback_principal_id");
    let mut record = ProxyRecord {
        id: 0,
        name: CODEMODE_SANDBOX_ID.to_owned(),
        labels: json!({}),
        principal_id: Some(principal_id),
        fallback_principal_id: resolved_fallback_principal_id,
        requester_principal_id,
        suppress_console_delegate,
        autonomous_channel_turn,
        principal_assigned_at: None,
        requester_principal_assigned_at: None,
        principal_cache_version: None,
        principal: None,
        console_user_email: None,
        actor_email: None,
        console_user_id: None,
        console_user_admin: false,
        console_user_status: None,
        slack_bot_home_team: false,
        slack_channel_active: false,
        slack_history_channel_ids: json!([]),
        google_chat: GoogleChatClaims::default(),
        google_chat_delegate: false,
        has_owner_only_grant: false,
    };
    apply_principal_fields(&row, &mut record);
    populate_google_chat(pool, &mut record).await?;
    Ok(Some(record))
}

fn apply_principal_fields(row: &PgRow, record: &mut ProxyRecord) {
    record.principal_cache_version = row.get("principal_cache_version");
    record.principal = row.get("principal");
    record.console_user_email = row.get("console_user_email");
    record.actor_email = row.get("actor_email");
    record.console_user_id = row.get("console_user_id");
    record.console_user_admin = row.get("console_user_admin");
    record.console_user_status = row.get("console_user_status");
    record.slack_bot_home_team = row.get("slack_bot_home_team");
    record.slack_channel_active = row.get("slack_channel_active");
    record.slack_history_channel_ids = row.get("slack_history_channel_ids");
    record.has_owner_only_grant = row.get("has_owner_only_grant");
}

async fn populate_google_chat(pool: &PgPool, record: &mut ProxyRecord) -> Result<(), ApiError> {
    let Some(principal_id) = record.principal_id else {
        return Ok(());
    };
    record.google_chat =
        google_chat_claims(pool, principal_id, record.principal_field("labels")).await?;
    if record.id > 0
        && record.console_user_admin
        && record.console_user_status.as_deref() == Some("active")
        && record.principal_field("kind").as_str() == Some("gchat_dm")
        && let Some(principal) = centaur_console_db::find_principal(pool, principal_id).await?
    {
        record.google_chat_delegate =
            centaur_console_db::google_chat_permissions::google_dm_admin_user_id(
                pool, &principal, record.id,
            )
            .await?
            .is_some();
    }
    Ok(())
}

async fn google_chat_claims(
    pool: &PgPool,
    principal_id: i64,
    labels: &Value,
) -> Result<GoogleChatClaims, ApiError> {
    let rows = sqlx::query(
        "SELECT space_name, bool_or(send_enabled) AS send, bool_or(update_enabled) AS update, \
                bool_or(delete_enabled) AS delete, bool_or(upload_enabled) AS upload, \
                bool_or(download_enabled) AS download, bool_or(history_enabled) AS history, \
                bool_or(members_enabled) AS members, bool_or(reactions_enabled) AS reactions \
         FROM google_chat_space_permissions \
         WHERE principal_id = $1 OR role_id IN (SELECT role_id FROM principal_roles WHERE principal_id = $1) \
         GROUP BY space_name ORDER BY space_name",
    )
    .bind(principal_id)
    .fetch_all(pool)
    .await
    .map_err(centaur_console_db::Error::Database)?;
    let mut claims = GoogleChatClaims::default();
    let mut spaces = BTreeSet::new();
    for row in rows {
        let space: String = row.get("space_name");
        for (flag, targets) in [
            ("send", &mut claims.send_spaces),
            ("update", &mut claims.update_spaces),
            ("delete", &mut claims.delete_spaces),
            ("upload", &mut claims.upload_spaces),
            ("download", &mut claims.download_spaces),
            ("history", &mut claims.history_spaces),
            ("members", &mut claims.member_spaces),
            ("reactions", &mut claims.reaction_spaces),
        ] {
            if row.get::<bool, _>(flag) {
                targets.push(space.clone());
                spaces.insert(space.clone());
            }
        }
    }
    claims.dm_setup_targets = sqlx::query_scalar(
        "SELECT DISTINCT target_identity FROM google_chat_dm_permissions \
         WHERE setup_enabled AND (principal_id = $1 OR role_id IN (SELECT role_id FROM principal_roles WHERE principal_id = $1)) \
         ORDER BY target_identity",
    )
    .bind(principal_id)
    .fetch_all(pool)
    .await
    .map_err(centaur_console_db::Error::Database)?;
    let ids: Vec<_> = spaces
        .iter()
        .map(|space| space.trim_start_matches("spaces/"))
        .collect();
    let readers = sqlx::query(
        "SELECT labels FROM principals WHERE kind = 'gchat_dm' AND labels ->> 'gchat_space_id' = ANY($1)",
    )
    .bind(ids)
    .fetch_all(pool)
    .await
    .map_err(centaur_console_db::Error::Database)?;
    let mut subjects: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for row in readers {
        let labels: Value = row.get("labels");
        if let (Some(id), Some(email)) = (
            labels["gchat_space_id"].as_str(),
            labels["google_email"].as_str().and_then(reader_email),
        ) {
            subjects
                .entry(format!("spaces/{id}"))
                .or_default()
                .insert(email);
        }
    }
    let configured = &labels["google_chat_reader_subjects"];
    let parsed;
    let configured = if let Some(raw) = configured.as_str() {
        parsed = serde_json::from_str::<Value>(raw).unwrap_or(Value::Null);
        &parsed
    } else {
        configured
    };
    if let Some(configured) = configured.as_object() {
        for (space, email) in configured {
            if spaces.contains(space)
                && let Some(email) = email.as_str().and_then(reader_email)
            {
                subjects.entry(space.clone()).or_default().insert(email);
            }
        }
    }
    claims.reader_subjects = subjects
        .into_iter()
        .filter_map(|(space, emails)| {
            (emails.len() == 1).then(|| (space, emails.into_iter().next().unwrap()))
        })
        .collect();
    Ok(claims)
}

fn reader_email(email: &str) -> Option<String> {
    // Same address grammar as Console's URI::MailTo::EMAIL_REGEXP.
    static EMAIL: OnceLock<Regex> = OnceLock::new();
    let pattern = EMAIL.get_or_init(|| {
        Regex::new(r"\A[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\z").unwrap()
    });
    let email = email.trim().to_lowercase();
    pattern.is_match(&email).then_some(email)
}
