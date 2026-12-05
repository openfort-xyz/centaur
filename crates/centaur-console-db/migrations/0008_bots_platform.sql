-- Named bots on Google Chat as well as Slack. Chat app credentials live in the
-- bot deployment's environment, so only Slack rows carry app credentials.
ALTER TABLE public.bots
    ADD COLUMN platform text NOT NULL DEFAULT 'slack',
    ALTER COLUMN slack_app_id DROP NOT NULL,
    ALTER COLUMN slack_bot_user_id DROP NOT NULL,
    ALTER COLUMN slack_bot_token DROP NOT NULL,
    ALTER COLUMN slack_signing_secret DROP NOT NULL,
    ADD CONSTRAINT bots_platform_check CHECK (platform IN ('slack', 'google_chat')),
    ADD CONSTRAINT bots_slack_credentials_check CHECK (
        platform <> 'slack' OR (
            slack_app_id IS NOT NULL
            AND slack_bot_user_id IS NOT NULL
            AND slack_bot_token IS NOT NULL
            AND slack_signing_secret IS NOT NULL
        )
    );
