//! DB-backed tests for named bots on Slack and Google Chat.
//!
//! Set `CONSOLE_DB_TEST_DATABASE_URL` to a database migrated with
//! `cargo run -p centaur-console-db --example migrate -- <url>`. Each test inserts uniquely named
//! rows, so tests can share one database and run in parallel.

use centaur_console_db::areas::bots::{
    BotError, CreateBotInput, UpdateBotInput, create_bot, find_bot_runtime_by_slug,
    list_active_slack_bots, principal_role_ids, update_bot,
};
use centaur_console_db::model::{ConsoleModel, Principal as PrincipalModel};
use sqlx::PgPool;

mod common;

use common::database;

fn unique(label: &str) -> String {
    format!("{label}-{:016x}", rand::random::<u64>())
}

async fn admin(pool: &PgPool) -> i64 {
    sqlx::query_scalar(
        "INSERT INTO users (email, status, created_at, updated_at) \
         VALUES ($1, 'active', now(), now()) RETURNING id",
    )
    .bind(format!("{}@example.test", unique("bots")))
    .fetch_one(pool)
    .await
    .unwrap()
}

fn input(slug: &str, platform: &str) -> CreateBotInput {
    CreateBotInput {
        slug: slug.to_owned(),
        name: "Helper".to_owned(),
        description: None,
        system_prompt: Some("You are Helper.".to_owned()),
        model: None,
        thinking_level: None,
        platform: platform.to_owned(),
        access_mode: "roles".to_owned(),
        allowed_role_ids: Vec::new(),
        slack_app_id: String::new(),
        slack_bot_user_id: String::new(),
        slack_bot_token: String::new(),
        slack_signing_secret: String::new(),
        enabled: true,
    }
}

#[tokio::test]
async fn google_chat_bots_need_no_slack_credentials_and_stay_off_the_slack_list() {
    let Some(pool) = database().await else {
        return;
    };
    let by = admin(&pool).await;
    let slug = unique("chat");
    let bot = create_bot(&pool, input(&slug, "google_chat"), by)
        .await
        .unwrap_or_else(|error| panic!("create chat bot: {error:?}"));
    assert_eq!(bot.platform, "google_chat");
    assert_eq!(bot.slack_app_id, None);
    assert_eq!(bot.principal_foreign_id, format!("bot-{slug}"));

    let updated = update_bot(
        &pool,
        &bot.id,
        UpdateBotInput {
            slack_app_id: Some("A123".to_owned()),
            enabled: Some(false),
            ..UpdateBotInput::default()
        },
    )
    .await
    .unwrap_or_else(|error| panic!("update chat bot: {error:?}"));
    assert_eq!(updated.slack_app_id, None);
    assert!(!updated.enabled);

    let runtime = find_bot_runtime_by_slug(&pool, &slug)
        .await
        .unwrap()
        .expect("chat bot runtime");
    assert_eq!(runtime.platform, "google_chat");

    sqlx::query("UPDATE bots SET enabled = true WHERE slug = $1")
        .bind(&slug)
        .execute(&pool)
        .await
        .unwrap();
    let slack = list_active_slack_bots(&pool).await.unwrap();
    assert!(slack.iter().all(|listed| listed.slug != slug));
}

#[tokio::test]
async fn slack_bots_still_require_slack_credentials() {
    let Some(pool) = database().await else {
        return;
    };
    let by = admin(&pool).await;
    let Err(BotError::Validation(errors)) =
        create_bot(&pool, input(&unique("slack"), "slack"), by).await
    else {
        panic!("a Slack bot without credentials must fail validation");
    };
    let errors = format!("{errors:?}");
    for field in ["slack_app_id", "slack_bot_token", "slack_signing_secret"] {
        assert!(errors.contains(field), "{field}: {errors}");
    }

    let Err(BotError::Validation(errors)) =
        create_bot(&pool, input(&unique("other"), "teams"), by).await
    else {
        panic!("an unknown platform must fail validation");
    };
    assert!(format!("{errors:?}").contains("platform"));
}

#[tokio::test]
async fn the_schema_rejects_slack_rows_without_credentials() {
    let Some(pool) = database().await else {
        return;
    };
    let by = admin(&pool).await;
    let principal: i64 = sqlx::query_scalar(
        "INSERT INTO principals (foreign_id, name, kind, labels, created_by_id, created_at, \
             updated_at) \
         VALUES ($1, 'Bot', 'bot', '{}', $2, now(), now()) RETURNING id",
    )
    .bind(unique("bot-raw"))
    .bind(by)
    .fetch_one(&pool)
    .await
    .unwrap();
    for platform in ["slack", "teams"] {
        let inserted = sqlx::query(
            "INSERT INTO bots (slug, name, principal_id, platform) VALUES ($1, 'Raw', $2, $3)",
        )
        .bind(unique("raw"))
        .bind(principal)
        .bind(platform)
        .execute(&pool)
        .await;
        assert!(inserted.is_err(), "{platform}");
    }
}

#[tokio::test]
async fn principal_role_ids_returns_the_roles_granted_to_those_principals() {
    let Some(pool) = database().await else {
        return;
    };
    let by = admin(&pool).await;
    let principal: i64 = sqlx::query_scalar(
        "INSERT INTO principals (foreign_id, name, kind, labels, created_by_id, created_at, \
             updated_at) \
         VALUES ($1, 'Requester', 'gchat_user', '{}', $2, now(), now()) RETURNING id",
    )
    .bind(unique("gchat-user"))
    .bind(by)
    .fetch_one(&pool)
    .await
    .unwrap();
    let role: i64 = sqlx::query_scalar(
        "INSERT INTO roles (foreign_id, name, labels, created_by_id, created_at, updated_at) \
         VALUES ($1, 'Bot users', '{}', $2, now(), now()) RETURNING id",
    )
    .bind(unique("bot-users"))
    .bind(by)
    .fetch_one(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO principal_roles (principal_id, role_id, created_at, updated_at) \
         VALUES ($1, $2, now(), now())",
    )
    .bind(principal)
    .bind(role)
    .execute(&pool)
    .await
    .unwrap();

    let oid = PrincipalModel::oid(principal);
    assert_eq!(
        principal_role_ids(&pool, &[oid.as_str(), "not-an-oid"])
            .await
            .unwrap(),
        vec![role]
    );
    assert!(principal_role_ids(&pool, &[]).await.unwrap().is_empty());
}
