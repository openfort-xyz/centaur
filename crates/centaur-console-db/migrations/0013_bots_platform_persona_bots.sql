-- Upstream persona bots (0009) are Slack-platform rows with no Slack app, so
-- the fork's platform check may only keep Slack credentials off Chat bots.
-- A Chat bot always runs as its own principal.
ALTER TABLE public.bots
    DROP CONSTRAINT bots_slack_credentials_check,
    ADD CONSTRAINT bots_google_chat_identity_check CHECK (
        platform <> 'google_chat' OR (slack_app_id IS NULL AND principal_id IS NOT NULL)
    );
